use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, BurnChecked, Mint, TokenAccount, TokenInterface, TransferChecked,
};

use crate::constants::{LP_VAULT_OWNER, USDC_MINT};
use crate::errors;
use crate::MxlpManage;
use crate::RedeemRecord;

// 赎回审核触发
pub fn redeem_audit(
    ctx: Context<RedeemAudit>,
    redeem_address: Pubkey,
    audit: bool
) -> Result<()> {
    let decimals_usdc = ctx.accounts.usdc_mint.decimals;
    let decimals_mxlp = ctx.accounts.mxlp_mint.decimals;
    msg!("赎回审核: {:?}, audit={}", redeem_address, audit);

    let mxlpManage = &ctx.accounts.mxlp_manage;
    let redeemRecord = &ctx.accounts.redeem_record;

    // 流通份额
    let mxlpTotal: u64 = mxlpManage
        .total_minted
        .checked_sub(mxlpManage.total_burned)
        .ok_or(errors::ErrorCode::MathOverflow)?;

    // 金库记账资产总额（不是 lp_vault / usdc_pool 的实时余额）
    let totalAssets: u64 = mxlpManage.total_assets;

    let mxlp_amount: u64 = redeemRecord.mxlp_amount;
    let min_usdc_out: u64 = redeemRecord.min_usdc_out;
    require!(mxlp_amount > 0, errors::ErrorCode::ZeroAmount);

    if audit {
        // 审核成功,转移USDC销毁MXLP

        // 计算USDC产出：u128 中间量，先乘后除，付出资产时向下取整（永不偏向用户）
        // usdc_amount = mxlp_amount * totalAssets / mxlpTotal
        require!(mxlpTotal > 0, errors::ErrorCode::VaultAssetsWithoutShares);
        require!(totalAssets > 0, errors::ErrorCode::VaultSharesWithoutAssets);
        let usdc_amount: u64 = u64::try_from(
            (mxlp_amount as u128)
                .checked_mul(totalAssets as u128)
                .ok_or(errors::ErrorCode::MathOverflow)?
                / (mxlpTotal as u128),
        )
        .map_err(|_| errors::ErrorCode::MathOverflow)?;

        require!(usdc_amount > 0, errors::ErrorCode::ZeroAmount);

        // 用户在申请赎回时设定的滑点下限
        require!(
            usdc_amount >= min_usdc_out,
            errors::ErrorCode::SlippageExceeded
        );

        msg!(
            "share ratio: total_assets={} / mxlp_total={} -> usdc_amount={}",
            totalAssets,
            mxlpTotal,
            usdc_amount
        );

        // 转移USDC
        let signer_seeds_usdc: &[&[&[u8]]] = &[&[b"usdc-pool", &[ctx.bumps.usdc_pool]]];
        let cpi_accounts_usdc = TransferChecked {
            mint: ctx.accounts.usdc_mint.to_account_info(),
            from: ctx.accounts.usdc_pool.to_account_info(),
            to: ctx.accounts.redeem_usdc_account.to_account_info(),
            authority: ctx.accounts.usdc_pool.to_account_info(),
        };
        let cpi_program_usdc = ctx.accounts.token_program.to_account_info();
        let cpi_context_usdc = CpiContext::new(cpi_program_usdc, cpi_accounts_usdc).with_signer(signer_seeds_usdc);
        token_interface::transfer_checked(cpi_context_usdc, usdc_amount, decimals_usdc)?;
        msg!("转移USDC到用户账户: {:?}", usdc_amount);

        // 销毁MXLP
        let signer_seeds_mxlp: &[&[&[u8]]] = &[&[b"mxlp-pool", &[ctx.bumps.mxlp_pool]]];
        let cpi_ctx_mxlp = CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            BurnChecked {
                mint: ctx.accounts.mxlp_mint.to_account_info(),
                from: ctx.accounts.mxlp_pool.to_account_info(),
                authority: ctx.accounts.mxlp_pool.to_account_info(), // 程序的PDA是授权者
            },
        ).with_signer(signer_seeds_mxlp);
        token_interface::burn_checked(cpi_ctx_mxlp, mxlp_amount, decimals_mxlp)?;

        // 记账（checked，失败是干净的错误而不是 panic）
        let mxlpManage = &mut ctx.accounts.mxlp_manage;
        mxlpManage.total_burned = mxlpManage
            .total_burned
            .checked_add(mxlp_amount)
            .ok_or(errors::ErrorCode::MathOverflow)?;
        mxlpManage.total_assets = mxlpManage
            .total_assets
            .checked_sub(usdc_amount)
            .ok_or(errors::ErrorCode::MathOverflow)?;

        msg!(
            "赎回成功! 销毁MXLP: {}, 赎回USDC: {}, 金库剩余记账资产: {}",
            mxlp_amount,
            usdc_amount,
            mxlpManage.total_assets
        );
    } else {
        // 审核失败,退回MXLP
        let signer_seeds_mxlp: &[&[&[u8]]] = &[&[b"mxlp-pool", &[ctx.bumps.mxlp_pool]]];
        let cpi_accounts_mxlp = TransferChecked {
            mint: ctx.accounts.mxlp_mint.to_account_info(),
            from: ctx.accounts.mxlp_pool.to_account_info(),
            to: ctx.accounts.redeem_mxlp_account.to_account_info(),
            authority: ctx.accounts.mxlp_pool.to_account_info(),
        };
        let cpi_program_mxlp = ctx.accounts.token_program.to_account_info();
        let cpi_context_mxlp = CpiContext::new(cpi_program_mxlp, cpi_accounts_mxlp).with_signer(signer_seeds_mxlp);
        token_interface::transfer_checked(cpi_context_mxlp, mxlp_amount, decimals_mxlp)?;
        msg!("转移MXLP到用户账户: {:?}", mxlp_amount);

        msg!("赎回失败! 退回MXLP: {}", mxlp_amount);
    }
    Ok(())
}

// 赎回审核触发
#[derive(Accounts)]
#[instruction(redeem_address: Pubkey)]
pub struct RedeemAudit<'info> {

    // USDC 代币（地址编译期固定，见 constants::USDC_MINT）
    #[account(mut, address = USDC_MINT @ errors::ErrorCode::InvalidUsdcMint)]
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

    // MXLP 赎回流动性池
    #[account(
        mut,
        seeds = [b"mxlp-pool"],
        bump,
        token::mint = mxlp_mint,
    )]
    pub mxlp_pool: InterfaceAccount<'info, TokenAccount>,

    // 赎回USDC代币账户（必须是赎回记录里绑定地址名下的USDC账户）
    // Box: 约束变多后 try_accounts 栈帧会超过 SBF 4KB 上限，装箱放到堆上（不影响账户列表/IDL）
    #[account(
        mut,
        token::mint = usdc_mint,
        constraint = redeem_usdc_account.owner == redeem_address @ errors::ErrorCode::InvalidRedeemAccount,
    )]
    pub redeem_usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,

    // 赎回MXLP代币账户（必须是赎回记录里绑定地址名下的MXLP账户）
    #[account(
        mut,
        token::mint = mxlp_mint,
        constraint = redeem_mxlp_account.owner == redeem_address @ errors::ErrorCode::InvalidRedeemAccount,
    )]
    pub redeem_mxlp_account: Box<InterfaceAccount<'info, TokenAccount>>,

    // 赎回记录PDA
    #[account(
        mut,
        close = signer,
        seeds = [b"redeem-record", redeem_address.as_ref()],
        bump,
        constraint = redeem_record.redeem_address == redeem_address @ errors::ErrorCode::InvalidRedeemAccount,
    )]
    pub redeem_record: Account<'info, RedeemRecord>,

    // LP池金库（必须为USDC账户，且所有权归已知LP金库所有者，与 purchase_mxlp 同约束）
    #[account(
        mut,
        token::mint = usdc_mint,
        constraint = lp_vault.owner == LP_VAULT_OWNER @ errors::ErrorCode::InvalidLpVault,
    )]
    pub lp_vault: Box<InterfaceAccount<'info, TokenAccount>>,

    // 签名账户
    #[account(mut)]
    pub signer: Signer<'info>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

pub const OWNER: &str = "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd";     // 限制仅限合约所有者调用
// 限制仅限合约所有者调用
pub fn redeem_audit_check(ctx: &Context<RedeemAudit>) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.signer.key(),
        OWNER.parse::<Pubkey>().unwrap(),
        errors::ErrorCode::NotOwner
    );
    Ok(())
}
