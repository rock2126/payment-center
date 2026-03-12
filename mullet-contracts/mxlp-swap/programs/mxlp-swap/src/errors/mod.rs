use anchor_lang::prelude::*;

#[error_code]
pub enum ErrorCode {
    
    #[msg("Repeat Apply Redeem")]
    RepeatApplyRedeem,
    
    #[msg("Only owner can call this function!")]
    NotOwner,

    #[msg("Invalid LP vault: must be the authorized USDC vault owned by the known LP vault owner")]
    InvalidLpVault,
}

