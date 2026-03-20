use anchor_lang::prelude::*;

#[error_code]
pub enum ErrorCode {
    #[msg("transfer failed")]
    TransferFailed,

    #[msg("No data")]
    NoData,

    #[msg("recharge failed")]
    RechargeFailed,

    #[msg("account money lack")]
    AccountMoneyLack,
    #[msg("LB money lack")]
    LbMoneyLack,

    #[msg("Only owner can call this function!")]
    NotOwner,

    #[msg("金额不足")]
    InsufficientAmount,
    #[msg("份额不足")]
    InsufficientShares,
    #[msg("无效金额")]
    InvalidAmount,
    #[msg("基金池流动性不足")]
    InsufficientPoolLiquidity,
    #[msg("未授权操作")]
    Unauthorized,
    #[msg("页面已满")]
    PageFull,
    #[msg("MUSD 铸币失败")]
    MusdMintFailed,
    #[msg("MUSD 销毁失败")]
    MusdBurnFailed,
    #[msg("合约已暂停，操作被拒绝")]
    ContractPaused,
}
