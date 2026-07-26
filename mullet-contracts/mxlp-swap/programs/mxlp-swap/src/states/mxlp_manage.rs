use anchor_lang::prelude::*;

// MXLP代币管理PDA
#[account]
#[derive(InitSpace, Debug)]
pub struct MxlpManage {

    // 累计铸造数量
    pub total_minted: u64,

    // 累计销毁数量
    pub total_burned: u64,

    // 金库记账资产总额（USDC 最小单位）
    // 只在 purchase_mxlp 里累加、在 redeem_audit 里扣减；
    // 绝不读取 token account 的实时余额，否则任何人都能靠直接转账操纵份额价格。
    pub total_assets: u64,

}