use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod musd;

use musd::*;

declare_id!("MULLw8kQyyGDKjKtagxoKMHiKioNtZRMQbYbpzwqSaH");

#[program]
pub mod mullet_trade_dapp {
    use super::*;

    // 初始化用户 MUSD 专属账户（与 USDC 账户独立，首次使用前调用）
    #[access_control(musd::init_musd_account_check(&ctx))]
    pub fn init_musd_account(ctx: Context<InitMusdAccount>, trade_account_id: String) -> Result<()> {
        musd::init_musd_account(ctx, trade_account_id)
    }

    // 铸造 MUSD 到用户 MUSD 账户（USDC 归集完成后调用）
    #[access_control(musd::mint_to_check(&ctx))]
    pub fn mint_to(ctx: Context<MintToMusd>, trade_account_id: String, amount: u64) -> Result<()> {
        musd::mint_to(ctx, trade_account_id, amount)
    }

    // 销毁用户 MUSD（提现申请通过后，转账前调用）
    #[access_control(musd::burn_musd_check(&ctx))]
    pub fn burn_musd(ctx: Context<BurnMusd>, trade_account_id: String, amount: u64) -> Result<()> {
        musd::burn_musd(ctx, trade_account_id, amount)
    }
}

