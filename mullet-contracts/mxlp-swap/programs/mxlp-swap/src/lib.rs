pub mod constants;
pub mod errors;
pub mod instructions;
pub mod states;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use states::*;

// 8KYGPUeMKA8vPfzfzu3qCZYHAqhbY3n31iHPCdHDPgpN
declare_id!("3K1FyDbY62pbBPTt9uj6t57PaGKRDNztMCbZtJvg7SsB");

#[program]
pub mod mxlp_swap {
    use super::*;

    // 创建MXLP代币工厂
    #[access_control(instructions::create_mxlp_check(&ctx))]
    pub fn create_mxlp(ctx: Context<CreateMxlp>) -> Result<()> {
        instructions::create_mxlp(ctx)
    }

    // 使用USDC申购MXLP代币（min_mxlp_out = 调用方可接受的最低MXLP产出，滑点保护）
    pub fn purchase_mxlp(ctx: Context<PurchaseMxlp>, usdc_amount: u64, min_mxlp_out: u64) -> Result<()> {
        instructions::purchase_mxlp(ctx, usdc_amount, min_mxlp_out)
    }

    // 销毁MXLP代币赎回USDC（min_usdc_out = 调用方可接受的最低USDC产出，记录到PDA，审核时校验）
    pub fn redeem_mxlp(ctx: Context<RedeemMxlp>, mxlp_amount: u64, min_usdc_out: u64) -> Result<()> {
        instructions::redeem_mxlp(ctx, mxlp_amount, min_usdc_out)
    }

    // 赎回审核触发
    #[access_control(instructions::redeem_audit_check(&ctx))]
    pub fn redeem_audit(ctx: Context<RedeemAudit>, redeem_address: Pubkey, audit: bool) -> Result<()> {
        instructions::redeem_audit(ctx, redeem_address, audit)
    }
}
