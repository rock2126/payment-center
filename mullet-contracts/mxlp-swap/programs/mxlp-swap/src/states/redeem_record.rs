use anchor_lang::prelude::*;

// 赎回记录PDA
#[account]
#[derive(InitSpace, Debug)]
pub struct RedeemRecord {

    // 绑定赎回地址
    pub redeem_address: Pubkey,

    // MXLP数量
    pub mxlp_amount: u64,

    // 用户申请赎回时可接受的最低USDC产出（滑点保护，审核通过时校验）
    pub min_usdc_out: u64,

}
